// How a news post (newsStore.js) looks: by DM (newsSender.js) and in a server's
// staff channel (channelNews.js). The title and text are the developers' own,
// as written; the footer and buttons around them are in the reader's language.
// Neither pings anyone.

import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import { BRAND_COLOR } from "../guilds/guildJoin.js";
import { translate } from "../i18n/i18n.js";
import { messageEmbed } from "../messages/embeds.js";
import { newsButton } from "./newsButtons.js";
import { updatesOffButton } from "./updatesButtons.js";

const postEmbed = (post, footer) => messageEmbed().setColor(BRAND_COLOR).setTitle(post.title).setDescription(post.body).setFooter({ text: footer });

const linkButton = (url, label, emoji) => new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(url).setLabel(label).setEmoji(emoji);

// The post's "Read more" button, when it has a link.
const readMore = (post, language) => (post.link ? [linkButton(post.link, translate(language, "newsOpen"), "🦋")] : []);

// The DM, with the button that turns news off.
export function newsMessage(post, { language = "en" } = {}) {
  return {
    embeds: [postEmbed(post, translate(language, "newsFooter"))],
    components: [new ActionRowBuilder().addComponents(...readMore(post, language), newsButton(false, language))],
    allowedMentions: { parse: [] },
  };
}

// The post in a server's staff channel. The footer says why it's in that one:
// the server picked it, or (`automatic`) it hasn't chosen and Discord posts for
// its moderators there. One button turns updates off, and `dashboardUrl` adds
// one to the page where the channel is changed.
export function channelNewsMessage(post, { language = "en", dashboardUrl, guildId, automatic = false } = {}) {
  const buttons = [
    ...readMore(post, language),
    updatesOffButton(language),
    ...(dashboardUrl ? [linkButton(`${dashboardUrl}/g/${guildId}/logging`, translate(language, "updatesManage"), "⚙️")] : []),
  ];
  return {
    embeds: [postEmbed(post, translate(language, automatic ? "updatesFooterAutomatic" : "updatesFooter")).setAuthor({ name: translate(language, "updatesAuthor") })],
    components: [new ActionRowBuilder().addComponents(...buttons)],
    allowedMentions: { parse: [] },
  };
}
