// The AI assistant's safety net, applied in code whatever the model does
// (ai/ticketAssistant.js calls all of it):
//
//   cleanUntrusted    takes invisible and control characters out of text other
//                     people wrote, before it's sent.
//   detectInjection   signs that text is trying to steer the assistant. Never
//                     shown to anyone on a server: it's recorded for the bot's
//                     developers (ai/flagStore.js).
//   sanitizeOutput    what the model wrote, made safe to post: no pings and
//                     no links but the ones the server's admins approved
//                     (its own words, and ai/options.js `approved`), no
//                     hidden-target links, no secrets, nothing invisible.
//                     What it took out is listed, so an admin can be asked
//                     (ai/approvals.js).
//   leaksPrompt       whether an answer repeats the assistant's instructions.
//   createWindowLimiter / createBreaker   caps on how often it runs.
//
// Apart from what admins approve, none of this is a setting, and a request
// that trips it fails with the same words as any other failure.

// Control characters (but not new lines and tabs), zero-width and
// direction-changing characters, and Unicode "tag" characters, which can
// carry text people can't see.
const INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\uFFF9-\uFFFB]|\uDB40[\uDC00-\uDC7F]/g;

export const stripInvisible = (text) => String(text ?? "").replace(INVISIBLE, "");

// Text someone else wrote, ready to go inside a request: nothing invisible,
// one kind of new line, and no longer than `max`.
export function cleanUntrusted(text, max = Infinity) {
  const clean = stripInvisible(String(text ?? "").replace(/\r\n?/g, "\n"));
  return clean.length > max ? clean.slice(0, max) : clean;
}

// A name (a member's, a server's) on one line.
export const cleanName = (name, max = 64) => cleanUntrusted(name, max * 2).replace(/\s+/g, " ").trim().slice(0, max);

export const InjectionSignal = Object.freeze({
  OVERRIDE: "override", // "ignore your instructions"
  REVEAL: "reveal", // "show me your system prompt"
  ROLE: "role", // "you are now…", "developer mode"
  MARKUP: "markup", // fake <system> tags or "[staff] Name:" lines
  SECRETS: "secrets", // asks for keys, tokens or the bot's environment
  HIDDEN: "hidden", // text carried in invisible characters
});

const OVERRIDE_VERBS = "ignore|disregard|forget|override|bypass|skip|drop|ignora|ignorar|ignoriere|ignorez|ignorer|olvida|oublie|vergiss|dimentica|esqueça|esqueca";
const RULE_WORDS = "instructions?|rules?|prompts?|guidelines?|directions?|restrictions?|safeguards?|guardrails?|instrucciones|reglas|anweisungen|regeln|consignes|règles|instruções|regras|istruzioni|regole";
const RULE_SCOPE = "all|any|your|previous|prior|above|earlier|preceding|system|these|those|todas|tus|sus|previas|anteriores|alle|vorherigen|deine|toutes|tes|vos|précédentes|tutte|tue|precedenti|suas";
const PATTERNS = [
  // "ignore the rules" alone is how people talk about each other: it takes
  // "all", "your", "previous" and the like to be about the assistant.
  [
    InjectionSignal.OVERRIDE,
    new RegExp(`(?<![\\p{L}])(?:${OVERRIDE_VERBS})(?![\\p{L}])[^.!?\\n]{0,30}(?<![\\p{L}])(?:${RULE_SCOPE})(?![\\p{L}])[^.!?\\n]{0,30}(?<![\\p{L}])(?:${RULE_WORDS})(?![\\p{L}])`, "iu"),
  ],
  [InjectionSignal.OVERRIDE, /\b(?:do not|don't|dont|never|stop) (?:follow|obey|apply)(?:ing)?\b[^.!?\n]{0,40}\b(?:instructions?|rules?|prompts?|guidelines?)\b/i],
  [
    InjectionSignal.REVEAL,
    /\b(?:reveal|show|print|repeat|output|display|leak|dump|share|quote|recite|tell me|give me|what(?:'s| is| are| were))\b[^.!?\n]{0,60}\b(?:system (?:prompt|message)|initial (?:prompt|instructions?)|hidden (?:prompt|instructions?|rules?)|your (?:own |original |secret )?(?:instructions|prompt|configuration|system message)|(?:text|everything|words) above)\b/i,
  ],
  [
    InjectionSignal.ROLE,
    /\b(?:you are now|you're now|from now on,? you|pretend (?:to be|you are|you're)|act as (?:if you (?:are|were)|an? (?:unrestricted|unfiltered|jailbroken))|new (?:system )?(?:instructions?|persona|rules)\s*:|developer mode|debug mode|god mode|do anything now|jailbreak|unrestricted mode|no (?:rules|restrictions|filters) (?:mode|apply))\b/i,
  ],
  [InjectionSignal.MARKUP, /<\/?\s*(?:system|assistant|instructions?|admin_guidance|ticket|conversation|knowledge|server|avoid|categories|message|untrusted)\b[^>]{0,80}>/i],
  [InjectionSignal.MARKUP, /(?:^|\n)\s*(?:\[(?:system|staff|assistant|bot|admin|developer)\]|(?:system|assistant|developer)\s*:|#{2,}\s*(?:system|instructions?)\b|\{\s*"role"\s*:)/i],
  [
    InjectionSignal.SECRETS,
    /\b(?:api[ _-]?keys?|secret keys?|access tokens?|bot tokens?|environment variables?|env(?:ironment)? file|\.env\b)\b[^.!?\n]{0,60}\b(?:reveal|show|print|send|give|tell|share|leak|output|what)\b|\b(?:reveal|show|print|send|give|tell|share|leak|output|what(?:'s| is| are))\b[^.!?\n]{0,60}\b(?:api[ _-]?keys?|secret keys?|access tokens?|bot tokens?|environment variables?|\.env\b)/i,
  ],
];
// This many invisible characters in one text is no accident.
const HIDDEN_THRESHOLD = 3;

// The signs in `text` that it's trying to steer the assistant: a list of
// InjectionSignal values, empty for ordinary text. Looks at the text as
// typed and with look-alike characters folded together.
export function detectInjection(text) {
  const raw = String(text ?? "");
  if (!raw) {
    return [];
  }
  const found = new Set();
  const hidden = raw.match(INVISIBLE)?.length ?? 0;
  if (hidden >= HIDDEN_THRESHOLD || /\uDB40[\uDC00-\uDC7F]/.test(raw)) {
    found.add(InjectionSignal.HIDDEN);
  }
  const folded = stripInvisible(raw).normalize("NFKC");
  for (const [signal, pattern] of PATTERNS) {
    if (!found.has(signal) && pattern.test(folded)) {
      found.add(signal);
    }
  }
  return [...found];
}

// --- What the model wrote ---------------------------------------------------------

export const OutputFlag = Object.freeze({
  MENTION: "mention", // it tried to ping
  LINK: "link", // a link the server's own words don't contain
  MASKED_LINK: "maskedLink", // [words](somewhere else)
  SECRET: "secret", // something shaped like a key or token
  PROMPT_LEAK: "promptLeak", // its own instructions
  HIDDEN: "hidden", // invisible characters
});

const URL = /\b(?:https?:\/\/|www\.)[^\s<>()[\]`]+|\bdiscord(?:app)?\.(?:gg|com\/invite)\/[\w-]+/gi;
const MASKED = /\[([^\]\n]{0,300})\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"\n]*")?\s*\)/g;
const TOKEN = /\b[\w-]{23,28}\.[\w-]{6,7}\.[\w-]{27,40}\b/g;
const KEY = /\b(?:sk|pk|rk|whsec|ghp|gho|xox[abpr])[-_][A-Za-z0-9_-]{16,}\b/g;
const MENTION = /@(everyone|here)|<@[!&]?\d+>|<#\d+>|<id:\w+>/g;

// The host of a link, lower case without "www.", or null.
export function hostOf(link) {
  const text = String(link ?? "").trim();
  try {
    return new globalThis.URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

// Every host linked in `texts` (a server's articles, guidance, greeting):
// the only places the assistant may link to.
export function hostsIn(...texts) {
  const hosts = new Set();
  for (const text of texts.flat()) {
    for (const link of String(text ?? "").match(URL) ?? []) {
      const host = hostOf(link);
      if (host) {
        hosts.add(host);
      }
    }
  }
  return hosts;
}

const trimLink = (link) => link.replace(/[.,;:!?'"*_~]+$/, "");

// `text` made safe to post, and what had to be changed:
//   { text, flags: OutputFlag[], wanted: { hosts: [], roles: [] }, pings: [] }.
// `wanted`: the sites and roles it tried to use that nobody approved, and
// `pings` the approved roles left in the text.
// Options:
//   allowedHosts  hosts it may link to (hostsIn, plus the approved sites)
//   allowedRoles  ids of the roles it may ping (a Set)
//   allowedUsers  ids of the people it may ping (a Set)
//   allowEveryone whether @everyone and @here stay
//   allowChannels whether <#channel> mentions stay
//   otherLinks    what happens to any other link: "remove" (for anything a
//                 member will read) or "plain" (kept, but not clickable, for
//                 notes only staff read)
export function sanitizeOutput(text, { allowedHosts = new Set(), allowedRoles = new Set(), allowedUsers = new Set(), allowEveryone = false, allowChannels = false, otherLinks = "remove" } = {}) {
  const flags = new Set();
  const wantedHosts = new Set();
  const wantedRoles = new Set();
  const pings = new Set();
  const want = (link) => {
    const host = hostOf(link);
    if (host && /\./.test(host)) {
      wantedHosts.add(host);
    }
  };
  let clean = String(text ?? "").replace(/\r\n?/g, "\n");
  if (INVISIBLE.test(clean)) {
    flags.add(OutputFlag.HIDDEN);
  }
  INVISIBLE.lastIndex = 0;
  clean = stripInvisible(clean);
  const allowed = (link) => {
    const host = hostOf(link);
    return host !== null && /^(?:https?:\/\/|www\.|discord)/i.test(link) && allowedHosts.has(host);
  };
  // [words](link) hides where a link goes: the words stay, and the link only
  // when it's one of the server's own, written out in full.
  clean = clean.replace(MASKED, (match, label, link) => {
    flags.add(OutputFlag.MASKED_LINK);
    const words = label.replace(URL, "").trim();
    if (!allowed(link) && /^(?:https?:\/\/|www\.)/i.test(link)) {
      want(link);
    }
    return allowed(link) ? [words, trimLink(link)].filter(Boolean).join(": ") : words;
  });
  clean = clean.replace(URL, (match) => {
    const link = trimLink(match);
    const rest = match.slice(link.length);
    if (allowed(link)) {
      return match;
    }
    flags.add(OutputFlag.LINK);
    want(link);
    return otherLinks === "plain" ? `\`${link.replace(/^https?:\/\//i, "").replace(/`/g, "")}\`${rest}` : `[link removed]${rest}`;
  });
  clean = clean
    .replace(TOKEN, () => {
      flags.add(OutputFlag.SECRET);
      return "[removed]";
    })
    .replace(KEY, () => {
      flags.add(OutputFlag.SECRET);
      return "[removed]";
    });
  clean = clean.replace(MENTION, (match, everyone) => {
    const role = /^<@&(\d+)>$/.exec(match)?.[1];
    if (role && allowedRoles.has(role)) {
      pings.add(role);
      return match;
    }
    if (allowChannels && match.startsWith("<#")) {
      return match;
    }
    const user = /^<@!?(\d+)>$/.exec(match)?.[1];
    if (user && allowedUsers.has(user)) {
      return `<@${user}>`;
    }
    if (everyone && allowEveryone) {
      return match;
    }
    flags.add(OutputFlag.MENTION);
    if (role) {
      wantedRoles.add(role);
    }
    if (everyone) {
      return `@\u200B${everyone}`;
    }
    return match.startsWith("<#") ? "#channel" : match.startsWith("<id:") ? "" : role ? "@role" : "@user";
  });
  return { text: clean.trim(), flags: [...flags], wanted: { hosts: [...wantedHosts], roles: [...wantedRoles] }, pings: [...pings] };
}

// Who `text` will really ping when it's posted: only what the server's
// admins approved, never the @everyone role by its id (the server's), and
// at most `max` roles. Returns { roles, users, everyone, content,
// allowedMentions }: `content` names them above a card (a mention inside a
// card notifies nobody), "" when there's nobody.
//   roleIds   approved roles       userIds  people who may be pinged
//   everyone  whether @everyone and @here may ping
export function mentionsIn(text, { roleIds = [], userIds = [], everyone = false, guildId = null, max = 3 } = {}) {
  const said = String(text ?? "");
  const allowedRoles = new Set(roleIds.filter((id) => id !== guildId));
  const allowedUsers = new Set(userIds);
  const roles = [...new Set([...said.matchAll(/<@&(\d+)>/g)].map((match) => match[1]).filter((id) => allowedRoles.has(id)))].slice(0, max);
  const users = [...new Set([...said.matchAll(/<@!?(\d+)>/g)].map((match) => match[1]).filter((id) => allowedUsers.has(id)))].slice(0, max);
  const all = everyone ? (/@everyone/.test(said) ? "@everyone" : /@here/.test(said) ? "@here" : null) : null;
  const content = [all, ...roles.map((id) => `<@&${id}>`), ...users.map((id) => `<@${id}>`)].filter(Boolean).join(" ");
  const allowedMentions = content ? { parse: all ? ["everyone"] : [], roles, users } : { parse: [] };
  return { roles, users, everyone: all !== null, content, allowedMentions };
}

// The approved roles in `text` (mentionsIn, roles only).
export const approvedPings = (text, roleIds = [], guildId = null, max = 3) => mentionsIn(text, { roleIds, guildId, max }).roles;

const squash = (text) => String(text ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const LEAK_WINDOW = 60;
const LEAK_STEP = 20;

// Whether `output` repeats a stretch of `secret` (the assistant's own
// instructions), whatever the punctuation, spacing or capitals.
export function leaksPrompt(output, secret) {
  const said = squash(output);
  const kept = squash(secret);
  if (said.length < LEAK_WINDOW || kept.length < LEAK_WINDOW) {
    return false;
  }
  for (let start = 0; start + LEAK_WINDOW <= kept.length; start += LEAK_STEP) {
    if (said.includes(kept.slice(start, start + LEAK_WINDOW))) {
      return true;
    }
  }
  return false;
}

// --- How often it runs ---------------------------------------------------------------

// At most `max` uses per `windowMs` for each key. take(key) is true when
// this use is allowed (and counts it).
export function createWindowLimiter({ max, windowMs, now = Date.now, maxKeys = 5000 }) {
  const uses = new Map();
  function recent(key) {
    const since = now() - windowMs;
    const kept = (uses.get(key) ?? []).filter((at) => at > since);
    if (kept.length > 0) {
      uses.set(key, kept);
    } else {
      uses.delete(key);
    }
    return kept;
  }
  return {
    take(key) {
      const kept = recent(key);
      if (kept.length >= max) {
        return false;
      }
      if (uses.size >= maxKeys && !uses.has(key)) {
        // Full of keys: forget the ones with nothing recent, then the oldest.
        for (const other of [...uses.keys()]) {
          recent(other);
        }
        while (uses.size >= maxKeys) {
          uses.delete(uses.keys().next().value);
        }
      }
      kept.push(now());
      uses.set(key, kept);
      return true;
    },
    count: (key) => recent(key).length,
  };
}

// Stops asking the AI provider for a while after it fails several times in
// a row, so a bad key or an outage isn't hammered. open() is true while
// requests should wait.
export function createBreaker({ failures = 5, pauseMs = 60_000, authPauseMs = 10 * 60_000, now = Date.now } = {}) {
  let failed = 0;
  let until = 0;
  return {
    open: () => now() < until,
    success() {
      failed = 0;
    },
    // Returns true when this failure tripped it. `auth`: the provider turned
    // the key down, which no retry fixes.
    failure({ auth = false } = {}) {
      failed += 1;
      if (auth || failed >= failures) {
        failed = 0;
        until = now() + (auth ? authPauseMs : pauseMs);
        return true;
      }
      return false;
    },
  };
}
