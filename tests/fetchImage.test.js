import { describe, expect, it, vi } from "vitest";
import { fetchImage, ImageFetchError, sniffImage } from "../src/utils/fetchImage.js";

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const chunk = (type, data = []) => {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  Buffer.from(data).copy(out, 8);
  return out;
};
const png = (...chunks) => Buffer.concat([Buffer.from(PNG_HEAD), chunk("IHDR", new Array(13).fill(0)), ...chunks]);
const PNG = png(chunk("IDAT", [1, 2, 3]));
const webp = (fourcc, flags = 0) => Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.from(fourcc), Buffer.alloc(4), Buffer.from([flags, 0, 0, 0])]);

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
function respond(body, { status = 200, headers = {} } = {}) {
  return new Response(status >= 300 && status < 400 ? null : body, { status, headers });
}
const failure = async (promise) => promise.then(
  () => null,
  (error) => error,
);

describe("sniffImage", () => {
  it("tells picture types by their first bytes", () => {
    expect(sniffImage(PNG)).toEqual({ mime: "image/png", extension: "png", animated: false });
    expect(sniffImage(png(chunk("acTL", [0, 0, 0, 2, 0, 0, 0, 0]), chunk("IDAT")))).toMatchObject({ mime: "image/png", animated: true });
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]))).toMatchObject({ mime: "image/jpeg", animated: false });
    expect(sniffImage(Buffer.from("GIF89a\0\0\0\0\0\0", "latin1"))).toMatchObject({ mime: "image/gif", animated: true });
    expect(sniffImage(webp("VP8 "))).toMatchObject({ mime: "image/webp", animated: false });
    expect(sniffImage(webp("VP8X", 0x02))).toMatchObject({ mime: "image/webp", animated: true });
    expect(sniffImage(Buffer.from("\0\0\0\x1cftypavif\0\0\0\0", "latin1"))).toMatchObject({ mime: "image/avif", animated: false });
    expect(sniffImage(Buffer.from("\0\0\0\x1cftypavis\0\0\0\0", "latin1"))).toMatchObject({ mime: "image/avif", animated: true });
  });

  it("refuses everything else", () => {
    expect(sniffImage(Buffer.from("<!doctype html><html></html>"))).toBeNull();
    expect(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull();
    expect(sniffImage(Buffer.from("\0\0\0\x1cftypisom\0\0\0\0", "latin1"))).toBeNull();
    expect(sniffImage(Buffer.from([0x89, 0x50]))).toBeNull();
    expect(sniffImage(null)).toBeNull();
  });
});

describe("fetchImage", () => {
  const options = (fetchImpl, extra = {}) => ({ maxBytes: 1024, fetchImpl, lookup: publicLookup, ...extra });

  it("returns the picture and its type, whatever the server calls it", async () => {
    const fetchImpl = vi.fn(async () => respond(PNG, { headers: { "content-type": "text/html" } }));
    const image = await fetchImage(" https://example.com/a.png ", options(fetchImpl));
    expect(image).toMatchObject({ mime: "image/png", extension: "png", animated: false });
    expect(Buffer.compare(image.data, PNG)).toBe(0);
    expect(fetchImpl.mock.calls[0][1].redirect).toBe("manual");
  });

  it("refuses text that isn't a link, other schemes and logins", async () => {
    const fetchImpl = vi.fn();
    for (const link of ["", "party cat", "ftp://example.com/a.png", "file:///etc/passwd", "data:image/png;base64,AAAA", "https://user:pass@example.com/a.png"]) {
      expect(await failure(fetchImage(link, options(fetchImpl)))).toMatchObject({ name: "ImageFetchError", reason: "bad-link" });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("never opens a private address, typed or behind a name or a redirect", async () => {
    const fetchImpl = vi.fn();
    for (const link of ["http://127.0.0.1/a.png", "http://[::1]/a.png", "http://169.254.169.254/latest/meta-data", "http://10.0.0.5/a.png"]) {
      expect(await failure(fetchImage(link, options(fetchImpl)))).toMatchObject({ reason: "blocked" });
    }
    const privateLookup = async () => [{ address: "192.168.1.10", family: 4 }];
    expect(await failure(fetchImage("https://intranet.example/a.png", options(fetchImpl, { lookup: privateLookup })))).toMatchObject({ reason: "blocked" });
    expect(fetchImpl).not.toHaveBeenCalled();

    const redirecting = vi.fn(async () => respond(null, { status: 302, headers: { location: "http://127.0.0.1:3080/api" } }));
    expect(await failure(fetchImage("https://example.com/a.png", options(redirecting)))).toMatchObject({ reason: "blocked" });
    expect(redirecting).toHaveBeenCalledTimes(1);
  });

  it("follows a few redirects, then gives up", async () => {
    const hops = [respond(null, { status: 301, headers: { location: "/b.png" } }), respond(PNG)];
    const fetchImpl = vi.fn(async () => hops.shift());
    const image = await fetchImage("https://example.com/a.png", options(fetchImpl));
    expect(image.url.href).toBe("https://example.com/b.png");

    const loop = vi.fn(async () => respond(null, { status: 302, headers: { location: "/again" } }));
    expect(await failure(fetchImage("https://example.com/a.png", options(loop)))).toMatchObject({ reason: "unreachable" });
    expect(loop).toHaveBeenCalledTimes(4);
  });

  it("refuses a file over the limit, declared or not", async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(2000)]);
    const declared = async () => respond(big, { headers: { "content-length": String(big.length) } });
    expect(await failure(fetchImage("https://example.com/a.png", options(declared)))).toMatchObject({ reason: "too-big" });
    const streamed = async () => respond(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(PNG));
        controller.enqueue(new Uint8Array(2000));
        controller.close();
      },
    }));
    expect(await failure(fetchImage("https://example.com/a.png", options(streamed)))).toMatchObject({ reason: "too-big" });
  });

  it("refuses pages, errors and hosts that don't answer", async () => {
    expect(await failure(fetchImage("https://example.com/cat", options(async () => respond("<html>a cat</html>", { headers: { "content-type": "image/png" } }))))).toMatchObject({ reason: "not-image" });
    expect(await failure(fetchImage("https://example.com/a.png", options(async () => respond("gone", { status: 404 }))))).toMatchObject({ reason: "unreachable" });
    const down = async () => {
      throw new Error("ECONNREFUSED");
    };
    expect(await failure(fetchImage("https://example.com/a.png", options(down)))).toBeInstanceOf(ImageFetchError);
    expect(await failure(fetchImage("https://nowhere.example/a.png", options(down, { lookup: async () => [] })))).toMatchObject({ reason: "unreachable" });
  });
});
