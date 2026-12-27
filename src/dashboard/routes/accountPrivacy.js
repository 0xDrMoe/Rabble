// "Don't keep my messages" on the website's account page
// (members/messageOptOut.js). The only place this choice can be made.
//
//   GET    /api/me/message-copy   { off }: whether the person logged in asked that
//                                 no copy of their messages is kept
//   PUT    /api/me/message-copy   { off: true|false } sets it; answers like GET
//
// Registered by buildDashboard (../app.js).

const limit = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };

// Options: optOut (createMessageOptOut), and requireSession from buildDashboard.
export function registerAccountPrivacyRoutes(app, { optOut, requireSession }) {
  app.get("/api/me/message-copy", limit, async (request, reply) => {
    const session = requireSession(request, reply);
    if (!session) {
      return reply;
    }
    reply.header("Cache-Control", "no-store");
    return { off: optOut.isOn(session.userId) };
  });

  app.put("/api/me/message-copy", limit, async (request, reply) => {
    const session = requireSession(request, reply);
    if (!session) {
      return reply;
    }
    const off = request.body?.off;
    if (typeof off !== "boolean") {
      return reply.code(400).send({ error: "bad-choice" });
    }
    reply.header("Cache-Control", "no-store");
    return { off: optOut.set(session.userId, off) };
  });
}
