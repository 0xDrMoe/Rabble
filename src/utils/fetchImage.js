// Downloads a picture from a link someone typed, safely. The bot runs on a
// VPS, so the link (and every redirect) may only lead to a public address
// (see feeds/fetchFeed.js publicFetch), the download is capped in size and
// time, and what comes back is trusted by its first bytes, never by the
// address or the Content-Type the other side claims.

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isPrivateAddress, publicFetch } from "../feeds/fetchFeed.js";

const TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const USER_AGENT = "RabbleBot/1.0 (Discord bot image fetcher)";

export class ImageFetchError extends Error {
  name = "ImageFetchError";
  // `reason` is one of: bad-link, blocked, unreachable, not-image, too-big
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

const startsWith = (bytes, signature, offset = 0) => signature.every((byte, index) => bytes[offset + index] === byte);
const ascii = (bytes, start, end) => String.fromCharCode(...bytes.subarray(start, end));

// The picture type a file's first bytes say it is: { mime, extension,
// animated }, or null when it isn't a PNG, JPEG, GIF, WebP or AVIF.
// `animated` is true for GIFs, animated WebP, animated PNG and AVIF sequences.
export function sniffImage(bytes) {
  if (!bytes || bytes.length < 12) {
    return null;
  }
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { mime: "image/png", extension: "png", animated: isAnimatedPng(bytes) };
  }
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    return { mime: "image/jpeg", extension: "jpg", animated: false };
  }
  const head = ascii(bytes, 0, 6);
  if (head === "GIF87a" || head === "GIF89a") {
    return { mime: "image/gif", extension: "gif", animated: true };
  }
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") {
    // The extended header (VP8X) has an animation flag (bit 1 of its flags).
    const animated = bytes.length > 20 && ascii(bytes, 12, 16) === "VP8X" && (bytes[20] & 0x02) !== 0;
    return { mime: "image/webp", extension: "webp", animated };
  }
  if (ascii(bytes, 4, 8) === "ftyp") {
    const brand = ascii(bytes, 8, 12);
    if (brand === "avif" || brand === "avis") {
      return { mime: "image/avif", extension: "avif", animated: brand === "avis" };
    }
  }
  return null;
}

// An animated PNG has an acTL chunk before its first IDAT chunk.
function isAnimatedPng(bytes) {
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE ? bytes.readUInt32BE(offset) : new DataView(bytes.buffer, bytes.byteOffset).getUint32(offset);
    const type = ascii(bytes, offset + 4, offset + 8);
    if (type === "acTL") {
      return true;
    }
    if (type === "IDAT") {
      return false;
    }
    offset += 12 + length;
  }
  return false;
}

async function checkHost(url, lookup) {
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ImageFetchError("bad-link", "Links start with https://.");
  }
  if (url.username || url.password) {
    throw new ImageFetchError("bad-link", "Links can't contain a login.");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => []);
  if (addresses.length === 0) {
    throw new ImageFetchError("unreachable", `Couldn't find ${url.hostname}.`);
  }
  if (addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new ImageFetchError("blocked", "That address points to a private network.");
  }
}

async function readCapped(response, maxBytes) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const data = Buffer.from(await response.arrayBuffer());
    if (data.byteLength > maxBytes) {
      throw new ImageFetchError("too-big", "That file is too big.");
    }
    return data;
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new ImageFetchError("too-big", "That file is too big.");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

// GETs a public link and returns { data, mime, extension, animated, url }
// (url is where it ended up after redirects). Throws ImageFetchError.
// `maxBytes` is required; fetchImpl and lookup are for tests.
export async function fetchImage(link, { maxBytes, fetchImpl = publicFetch, lookup = dnsLookup, timeoutMs = TIMEOUT_MS } = {}) {
  let url;
  try {
    url = new URL(String(link ?? "").trim());
  } catch {
    throw new ImageFetchError("bad-link", "That isn't a link.");
  }
  // One time limit for the whole download, redirects included.
  const signal = AbortSignal.timeout(timeoutMs);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await checkHost(url, lookup);
    let response;
    try {
      response = await fetchImpl(url, {
        redirect: "manual",
        headers: { "User-Agent": USER_AGENT, Accept: "image/png, image/gif, image/webp, image/jpeg, image/avif, image/*;q=0.8" },
        signal,
      });
    } catch {
      throw new ImageFetchError("unreachable", `${url.hostname} didn't answer.`);
    }
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel?.().catch(() => {});
      try {
        url = new URL(location, url);
      } catch {
        throw new ImageFetchError("unreachable", "That link redirects nowhere.");
      }
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw new ImageFetchError("unreachable", `${url.hostname} answered ${response.status}.`);
    }
    if (Number(response.headers.get("content-length") ?? 0) > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      throw new ImageFetchError("too-big", "That file is too big.");
    }
    let data;
    try {
      data = await readCapped(response, maxBytes);
    } catch (error) {
      if (error instanceof ImageFetchError) {
        throw error;
      }
      throw new ImageFetchError("unreachable", `${url.hostname} stopped answering.`);
    }
    const kind = sniffImage(data);
    if (!kind) {
      throw new ImageFetchError("not-image", "That link isn't a picture.");
    }
    return { data, ...kind, url };
  }
  throw new ImageFetchError("unreachable", "Too many redirects.");
}
