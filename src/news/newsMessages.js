// How a news post (newsStore.js) looks: by DM (newsSender.js) and in a server's
// staff channel (channelNews.js). The title and text are the developers' own,
// as written; the footer and buttons around them are in the reader's language.
// The footer says where news is turned off (a DM says only that it can be
// changed on the dashboard: Moe's wording). There's no button for it. Neither
// pings anyone.

import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import { BRAND_COLOR } from "../guilds/guildJoin.js";
import { translate } from "../i18n/i18n.js";
import { messageEmbed } from "../messages/embeds.js";

const postEmbed = (post, footer) => messageEmbed().setColor(BRAND_COLOR).setTitle(post.title).setDescription(post.body).setFooter({ text: footer });

const linkButton = (url, label, emoji) => new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(url).setLabel(label).setEmoji(emoji);

// The post's "Read more" button, when it has a link.
const readMore = (post, language) => (post.link ? [linkButton(post.link, translate(language, "newsOpen"), "🦋")] : []);

// Discord refuses a row with nothing in it.
const buttonRows = (buttons) => (buttons.length > 0 ? [new ActionRowBuilder().addComponents(...buttons)] : []);

// The DM.
export function newsMessage(post, { language = "en" } = {}) {
  return {
    embeds: [postEmbed(post, translate(language, "newsFooter"))],
    components: buttonRows(readMore(post, language)),
    allowedMentions: { parse: [] },
  };
}

// The post in a server's staff channel. The footer says why it's in that one:
// the server picked it, or (`automatic`) it hasn't chosen and Discord posts for
// its moderators there. `dashboardUrl` adds a button to the page where staff
// change the channel or turn updates off.
export function channelNewsMessage(post, { language = "en", dashboardUrl, guildId, automatic = false } = {}) {
  const manage = dashboardUrl ? [linkButton(`${dashboardUrl}/g/${guildId}/logging`, translate(language, "updatesManage"), "⚙️")] : [];
  return {
    embeds: [postEmbed(post, translate(language, automatic ? "updatesFooterAutomatic" : "updatesFooter")).setAuthor({ name: translate(language, "updatesAuthor") })],
    components: buttonRows([...readMore(post, language), ...manage]),
    allowedMentions: { parse: [] },
  };
}
