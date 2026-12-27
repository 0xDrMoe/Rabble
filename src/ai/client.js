// The AI model behind the ticket assistant (ai/ticketAssistant.js): Claude,
// through Anthropic's official SDK. Only made when ANTHROPIC_API_KEY is set;
// without it every AI feature says it's off on this bot.
//
// The model never gets tools: it reads text and writes text (or JSON for
// triage), so it can't act on Discord whatever a ticket says. ask() takes
// no `tools` and sends none.

import Anthropic from "@anthropic-ai/sdk";

// Small and fast: summaries and triage don't need more, and it keeps the cost low.
export const DEFAULT_AI_MODEL = "claude-haiku-5-5";
// One try may take this long, and a failed one is tried once more: a member
// or a staff member is waiting on it.
const TIMEOUT_MS = 30_000;
const MAX_RETRIES = 1;

export const AiErrorCode = Object.freeze({
  OFF: "off", // no API key on this bot
  LIMIT: "limit", // the server used its AI requests for the month
  REFUSED: "refused", // the model declined
  RATE_LIMITED: "rateLimited", // the provider said slow down
  BAD_OUTPUT: "badOutput", // cut off, empty, or not the JSON asked for
  BLOCKED: "blocked", // a safeguard stopped it (ai/safety.js); people are told only that it failed
  FAILED: "failed", // anything else (network, provider down, bad key)
});

// What a person may be told for each code. Fixed words: nothing the provider
// said, and nothing about which safeguard stepped in, ever reaches them.
// When a safeguard or a cap stepped in they're told a limit was reached and
// pointed to Rabble support (LIMIT_REACHED), never which one.
export const LIMIT_REACHED = "The AI assistant reached a limit and couldn't help with this one. If this keeps happening, contact Rabble support.";
const MESSAGES = Object.freeze({
  off: "The AI assistant is off here.",
  limit: "This server is out of AI credits, or reached its own limit for the month.",
  refused: LIMIT_REACHED,
  rateLimited: "The AI is busy right now. Try again in a minute.",
  badOutput: "The AI couldn't answer. Try again in a moment.",
  blocked: LIMIT_REACHED,
  failed: "The AI couldn't answer. Try again in a moment.",
});
export const publicMessage = (code) => MESSAGES[code] ?? MESSAGES.failed;

export class AiError extends Error {
  name = "AiError";
  // `status` is the provider's HTTP status, when it answered with an error.
  constructor(code, message, { cause, status = null } = {}) {
    super(message, { cause });
    this.code = code;
    this.status = status;
  }
}

const FINISHED = new Set(["end_turn", "stop_sequence"]);

function errorCode(error) {
  if (error instanceof Anthropic.RateLimitError) {
    return AiErrorCode.RATE_LIMITED;
  }
  return AiErrorCode.FAILED;
}

// Options:
//   apiKey   ANTHROPIC_API_KEY; without one the client is unavailable
//   model    the model ID (AI_MODEL), Claude Haiku 5.5 by default
//   sdk      stands in for the Anthropic client in tests ({ messages: { create } })
export function createAiClient({ apiKey, model = DEFAULT_AI_MODEL, sdk } = {}) {
  const client = sdk ?? (apiKey ? new Anthropic({ apiKey, timeout: TIMEOUT_MS, maxRetries: MAX_RETRIES }) : null);
  const available = Boolean(client);

  // One request. `schema` asks for JSON in that shape (structured outputs)
  // and returns it parsed as `json`. Throws AiError.
  async function ask({ system, prompt, maxTokens = 1024, schema = null, effort = "low" }) {
    if (!client) {
      throw new AiError(AiErrorCode.OFF, "AI is off on this bot: ANTHROPIC_API_KEY isn't set.");
    }
    let response;
    try {
      response = await client.messages.create({
        model,
        max_tokens: maxTokens,
        system,
        messages: [{ role: "user", content: prompt }],
        output_config: { effort, ...(schema ? { format: { type: "json_schema", schema } } : {}) },
      });
    } catch (error) {
      // The provider's own words stay out of the error: they can name the
      // account, the request or the key's state.
      const code = errorCode(error);
      throw new AiError(code, publicMessage(code), { status: Number.isInteger(error?.status) ? error.status : null });
    }
    const usage = { inputTokens: response.usage?.input_tokens ?? 0, outputTokens: response.usage?.output_tokens ?? 0 };
    if (response.stop_reason === "refusal") {
      throw Object.assign(new AiError(AiErrorCode.REFUSED, "The AI declined this ticket."), { usage });
    }
    const text = (response.content ?? [])
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("")
      .trim();
    // Only an answer the model finished is used: not one that was cut off,
    // that didn't fit the JSON asked for, or that stopped for any reason
    // this code doesn't know.
    if (!text || !FINISHED.has(response.stop_reason)) {
      throw Object.assign(new AiError(AiErrorCode.BAD_OUTPUT, "The AI's answer was empty or cut off."), { usage });
    }
    if (!schema) {
      return { text, usage };
    }
    try {
      return { text, json: JSON.parse(text), usage };
    } catch {
      throw Object.assign(new AiError(AiErrorCode.BAD_OUTPUT, "The AI's answer wasn't valid JSON."), { usage });
    }
  }

  return { available, model, ask };
}

export const noAiClient = createAiClient();
