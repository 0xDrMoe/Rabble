// The one template every embed the bot shows members follows (log entries
// have their own, logs/logTemplate.js, and share the limits):
//
//   [avatar] Name                     who it's about, when there is someone
//   Title                             short, sentence case
//   Description
//   ┌ Label ┐ ┌ Label ┐               labelled facts
//   Footer part · footer part         small print, joined the same way everywhere
//
// Embeds are made with messageEmbed(), never with `new EmbedBuilder()`:
//   - colours come from MessageColor, so one meaning has one colour (a
//     server's own embed colour, from its Branding page, still wins where a
//     feature uses accentColor);
//   - text that is too long for Discord is cut to fit with "…", instead of
//     the whole message failing;
//   - empty parts are left out, and a footer's parts are joined with " · ".
//
// It returns a normal EmbedBuilder, so everything else works as before.

import { EmbedBuilder } from "discord.js";
import { clip, LogColor, LogLimit } from "../logs/logTemplate.js";

// Every colour a member-facing embed or card uses.
export const MessageColor = Object.freeze({
  // What the message means.
  brand: 0x7c5cff, // Rabble itself: news, Pro, welcome
  info: 0x5865f2, // neutral answers, lists and setup
  success: LogColor.positive,
  warning: LogColor.notice,
  danger: LogColor.negative,
  pending: 0xfee75c, // waiting for a decision
  muted: 0x95a5a6, // ended or closed
  neutral: LogColor.neutral, // handled, nothing more to do
  setup: 0x2b2d31, // editors only their user sees
  // Features with a colour of their own.
  music: 0xff5ec4,
  levels: 0xfaa61a,
  voice: 0x3ba55d,
  giveaway: 0xf1c40f,
  honeypot: 0xf9a826,
  drop: 0xeb459e,
  dropClaimed: 0x80848e,
  starboard: 0xf1c40f,
  highlight: 0xfee75c,
  report: 0xf0b232,
  assistant: LogColor.assistant,
  colors: 0x9b6bff,
  calendar: 0xc084fc,
  weeklyBoard: 0x22c55e,
  form: 0x8b5cf6,
  // Other services, in their own colours.
  twitch: 0x9146ff,
  kick: 0x53fc18,
  youtube: 0xff0000,
  streamEnded: 0x747f8d,
  // How serious a server audit finding is.
  critical: LogColor.negative,
  high: 0xf97316,
});

export const EmbedLimit = LogLimit;

const isBlank = (value) => value === undefined || value === null || (typeof value === "string" && value.trim() === "");

function cleanField(field) {
  if (!field || isBlank(field.name) || isBlank(field.value)) {
    return null;
  }
  return { ...field, name: clip(field.name, EmbedLimit.fieldName), value: clip(field.value, EmbedLimit.fieldValue) };
}

class MessageEmbed extends EmbedBuilder {
  setTitle(title) {
    return super.setTitle(isBlank(title) ? null : clip(String(title).trim(), EmbedLimit.title));
  }

  setDescription(description) {
    return super.setDescription(isBlank(description) ? null : clip(description, EmbedLimit.description));
  }

  // { name, iconURL, url }, or null. A missing name leaves the author line out.
  setAuthor(author) {
    if (!author || isBlank(author.name)) {
      return super.setAuthor(null);
    }
    return super.setAuthor({ ...author, name: clip(author.name, EmbedLimit.author), iconURL: author.iconURL || undefined });
  }

  // A sentence, a list of parts (joined with " · ", empty ones left out), or
  // { text, iconURL } where text is either.
  setFooter(footer) {
    const options = typeof footer === "string" || Array.isArray(footer) ? { text: footer } : footer;
    const parts = Array.isArray(options?.text) ? options.text.filter((part) => !isBlank(part)).join(" · ") : options?.text;
    if (isBlank(parts)) {
      return super.setFooter(null);
    }
    return super.setFooter({ ...options, text: clip(parts, EmbedLimit.footer), iconURL: options.iconURL || undefined });
  }

  addFields(...fields) {
    const room = EmbedLimit.fields - (this.data.fields?.length ?? 0);
    const clean = fields.flat().map(cleanField).filter(Boolean).slice(0, Math.max(0, room));
    return clean.length > 0 ? super.addFields(clean) : this;
  }

  setFields(...fields) {
    return super.setFields(fields.flat().map(cleanField).filter(Boolean).slice(0, EmbedLimit.fields));
  }

  setThumbnail(url) {
    return super.setThumbnail(url || null);
  }

  setImage(url) {
    return super.setImage(url || null);
  }
}

// A new embed in `color` (MessageColor, or a server's or person's own colour).
// Parts can be given here or added with the usual set… calls:
//   messageEmbed({ color: MessageColor.info, title, description, fields, footer: [page, id] })
export function messageEmbed({ color = MessageColor.info, title, url, description, fields, author, thumbnail, image, footer, timestamp } = {}) {
  const embed = new MessageEmbed().setColor(color);
  if (!isBlank(title)) {
    embed.setTitle(title);
  }
  if (!isBlank(url)) {
    embed.setURL(url);
  }
  if (!isBlank(description)) {
    embed.setDescription(description);
  }
  if (author) {
    embed.setAuthor(author);
  }
  if (fields) {
    embed.addFields(fields);
  }
  if (thumbnail) {
    embed.setThumbnail(thumbnail);
  }
  if (image) {
    embed.setImage(image);
  }
  if (footer) {
    embed.setFooter(footer);
  }
  if (timestamp !== undefined) {
    embed.setTimestamp(timestamp === true ? Date.now() : timestamp);
  }
  return embed;
}
