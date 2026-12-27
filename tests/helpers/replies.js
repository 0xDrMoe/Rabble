// What a templated reply looks like (src/messages/replies.js), for tests that
// check a reply's exact text: done("Saved.") is "✅ Saved.".
import { formatReply, ReplyKind } from "../../src/messages/replies.js";

export const done = (text) => formatReply(ReplyKind.DONE, text);
export const attention = (text) => formatReply(ReplyKind.ATTENTION, text);
export const denied = (text) => formatReply(ReplyKind.DENIED, text);
export const failed = (text) => formatReply(ReplyKind.FAILED, text);
