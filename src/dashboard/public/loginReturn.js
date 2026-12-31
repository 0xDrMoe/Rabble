// Where a logged-out person comes back to after logging in.
//
// Rabble posts links to a server's dashboard in Discord: the hello message's
// button, /dashboard, a case, a ticket, an appeal. Whoever opens one without
// being logged in gets a login that ends on that same page, not on the list
// of their servers.
//
// Only these exact shapes are ever carried through a login, so a link can
// never send someone to another site. The dashboard's own check
// (SAFE_NEXT in dashboard/app.js) is built from the same pattern, which keeps
// the two from drifting apart. No dependencies: the server uses this file too.

// A server's page, as the site's router reads it: the server alone, the
// server fresh from being added, or one of its pages, with the one item a
// link from Discord can point at.
export const SERVER_PAGE = /\/g\/\d{17,20}(?:\?added=1|(?:\/\w{1,30})?(?:\?(?:case|appeal|ticket)=\d{1,9})?)/;
const WHOLE_SERVER_PAGE = new RegExp(`^${SERVER_PAGE.source}$`);

// The address to come back to from this page, or null when it isn't a
// server's page. A query the list above doesn't know is left out, so the
// person still lands on the right page.
export function returnPath(pathname, search = "") {
  const path = String(pathname ?? "").replace(/\/+$/, "");
  const exact = `${path}${search ?? ""}`;
  if (WHOLE_SERVER_PAGE.test(exact)) {
    return exact;
  }
  return WHOLE_SERVER_PAGE.test(path) ? path : null;
}

// The login link for this page: one that comes back here when it can.
export function loginHref(pathname, search = "") {
  const back = returnPath(pathname, search);
  return back ? `/auth/login?next=${encodeURIComponent(back)}` : "/auth/login";
}
