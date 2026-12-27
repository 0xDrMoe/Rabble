// Coins for chatting: a member's message earns the server's "coins per
// message", at most once a minute. Bots, DMs and servers with the economy
// off earn nothing. See economy.js.

export function createMessageEarnings({ store, now = Date.now }) {
  function messageCreated(message) {
    if (!message.inGuild?.() || message.author?.bot || message.system || message.webhookId) {
      return false;
    }
    const config = store.config(message.guildId, now());
    if (!config.enabled || config.messageAmount <= 0) {
      return false;
    }
    return store.earnMessage(message.guildId, message.author.id, config.messageAmount, now());
  }

  return { messageCreated };
}
