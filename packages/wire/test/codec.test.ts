import { describe, expect, it } from "vitest";
import { Decoder, Encoder, encode } from "../src/index.ts";

const roundTrip = async (messages: unknown[]) => {
  const received: unknown[] = [];
  let bytes = 0;
  const decoder = new Decoder((message, size) => {
    received.push(message);
    bytes += size;
  });
  const encoder = new Encoder();
  const done = new Promise<void>((resolve) => {
    let left = messages.length;
    for (const message of messages) {
      encoder.send(message, (frames) => {
        for (const frame of frames) decoder.push(frame.slice().buffer);
        if (--left === 0) resolve();
      });
    }
  });
  await done;
  await new Promise((resolve) => setTimeout(resolve, 50));
  return { received, bytes };
};

describe("wire codec", () => {
  it("round trips small and large messages in order", async () => {
    const big = { type: "snapshot", text: "x".repeat(500_000), nested: Array.from({ length: 2000 }, (_, i) => ({ i })) };
    const messages = [{ type: "ping", sent: 1 }, big, { type: "batch", seq: 2 }, { type: "batch", seq: 3 }];
    const { received } = await roundTrip(messages);
    expect(received).toEqual(messages);
  });

  it("splits large messages into frames under 64 KB", async () => {
    const random = Array.from({ length: 200_000 }, () => Math.random().toString(36).slice(2)).join("");
    const frames = await encode({ random });
    expect(frames.length).toBeGreaterThan(1);
    for (const frame of frames) expect(frame.length).toBeLessThanOrEqual(64 * 1024 + 1);
  });

  it("compresses repetitive DOM data", async () => {
    const html = { root: Array.from({ length: 5000 }, (_, i) => ({ id: i, t: "el", tag: "div", attrs: { class: "card item" } })) };
    const raw = JSON.stringify(html).length;
    const sent = (await encode(html)).reduce((sum, frame) => sum + frame.length, 0);
    expect(sent).toBeLessThan(raw / 5);
  });

  it("can skip compression for data that doesn't compress, like video, and still decodes it", async () => {
    const random = Array.from({ length: 200_000 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join("");
    const message = { type: "canvas", data: random };
    const frames = await encode(message, false);
    expect(frames.every((frame) => (frame[0]! & 2) === 0)).toBe(true);
    const received: unknown[] = [];
    const decoder = new Decoder((decoded) => received.push(decoded));
    for (const frame of frames) decoder.push(frame.slice().buffer);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received).toEqual([message]);
  });

  it("keeps decoding after one message fails to handle", async () => {
    const received: unknown[] = [];
    const decoder = new Decoder((message) => {
      if ((message as { boom?: boolean }).boom) throw new Error("boom");
      received.push(message);
    });
    for (const message of [{ n: 1 }, { boom: true }, { n: 2 }]) for (const frame of await encode(message)) decoder.push(frame.slice().buffer);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received).toEqual([{ n: 1 }, { n: 2 }]);
  });
});
