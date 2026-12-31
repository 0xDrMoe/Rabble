// The link that adds the bot to a server, with the permissions every feature
// needs. Used by the dashboard and /botinfo. If a new feature needs more,
// change INVITE_PERMISSIONS here and in the README's setup steps.

export const INVITE_PERMISSIONS = "27892477193430";

export const inviteLink = (clientId) =>
  `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&scope=bot+applications.commands&permissions=${INVITE_PERMISSIONS}`;

// The link that adds the bot to a person's own account instead of a server (a
// "user install"): the commands that work anywhere (commands/anywhere.js) then
// follow them into every server and DM. Discord's own Add App button offers
// this choice only while the app uses Discord's install link, so a bot whose
// install link is its own site (the dashboard's /invite) offers it there.
export const accountInstallLink = (clientId) =>
  `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&integration_type=1&scope=applications.commands`;

// Whether the application, as Discord describes it (GET /applications/@me),
// can be added to an account: User Install is ticked in the Developer Portal.
export const canInstallToAccount = (application) => Object.hasOwn(application?.integration_types_config ?? {}, "1");
