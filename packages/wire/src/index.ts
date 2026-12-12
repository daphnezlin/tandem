import type { Anchor, Batch, CanvasMessage, Caret, ControlAction, Fill, ScrollPosition, Snapshot } from "@tandem/mirror";

export type Cursor = Anchor & { peer: string; name: string; color: string };

export type HostMessage =
  | { type: "snapshot"; snapshot: Snapshot; since: number; frame?: number }
  | { type: "fills"; fills: Fill[]; frame?: number }
  | { type: "batch"; batch: Batch; since: number; sent?: number; replay?: boolean; frame?: number }
  | { type: "viewport"; width: number; height: number }
  | { type: "frame"; frame: number; parent: number; node: number }
  | { type: "frame-gone"; frame: number }
  | { type: "pong"; sent: number; host: number }
  | { type: "waiting" }
  | { type: "ended" }
  | { type: "control"; allowed: boolean }
  | { type: "cursor"; cursor: Cursor }
  | { type: "cursor-gone"; peer: string }
  | { type: "tap"; cursor: Cursor }
  | { type: "scroll"; position: ScrollPosition }
  | { type: "asset"; id: number; ok: boolean; mime?: string; data?: string; reason?: string }
  | { type: "box-scroll"; id: number; top: number; left: number }
  | { type: "caret"; caret: Caret | null; frame?: number }
  | { type: "canvas"; id: number; message: CanvasMessage; frame?: number };

export type ViewerMessage =
  | { type: "ping"; sent: number }
  | { type: "resync" }
  | { type: "pointer"; anchor: Anchor | null }
  | { type: "tap"; anchor: Anchor }
  | { type: "asset"; id: number; url: string }
  | { type: "control"; action: ControlAction; frame?: number }
  | { type: "keyframe"; items?: [number, number][] }
  | { type: "visible"; items: [number, number][] };

export type SignalFromServer =
  | { type: "hello"; iceServers: RTCIceServer[] }
  | { type: "welcome"; peer: string; host: boolean; iceServers: RTCIceServer[] }
  | { type: "join"; peer: string; client?: string }
  | { type: "leave"; peer: string }
  | { type: "signal"; from: string; data: SignalData }
  | { type: "relay"; peer: string }
  | { type: "host-left" }
  | { type: "ended" }
  | { type: "host-back" };

export type SignalToServer = { type: "signal"; to: string; data: SignalData } | { type: "relay" };

export const PEER_ID_LENGTH = 36;

export type SignalData = { description: RTCSessionDescriptionInit } | { candidate: RTCIceCandidateInit };

export const ICE_SERVERS: RTCIceServer[] = [{ urls: "stun:stun.cloudflare.com:3478" }];

export const now = () => Date.now();

const CHUNK = 64 * 1024;
const COMPRESS_OVER = 1024;
const MORE = 1;
const GZIP = 2;

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const piped = new Blob([bytes as BlobPart]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(piped).arrayBuffer());
}

export async function encode(message: unknown, compress = true): Promise<Uint8Array[]> {
  const json = new TextEncoder().encode(JSON.stringify(message));
  const gzip = compress && json.length > COMPRESS_OVER;
  const body = gzip ? await pipe(json, new CompressionStream("gzip")) : json;
  const frames: Uint8Array[] = [];
  for (let offset = 0; offset < body.length || frames.length === 0; offset += CHUNK) {
    const part = body.subarray(offset, offset + CHUNK);
    const frame = new Uint8Array(part.length + 1);
    frame[0] = (offset + CHUNK < body.length ? MORE : 0) | (gzip ? GZIP : 0);
    frame.set(part, 1);
    frames.push(frame);
  }
  return frames;
}

export class Decoder {
  private parts: Uint8Array[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(private onMessage: (message: unknown, bytes: number) => void) {}

  push(data: ArrayBuffer): void {
    const frame = new Uint8Array(data);
    this.parts.push(frame.subarray(1));
    if (frame[0]! & MORE) return;
    const parts = this.parts;
    this.parts = [];
    const gzip = (frame[0]! & GZIP) !== 0;
    this.queue = this.queue.then(async () => {
      const size = parts.reduce((sum, part) => sum + part.length, 0);
      const body = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) {
        body.set(part, offset);
        offset += part.length;
      }
      try {
        const json = gzip ? await pipe(body, new DecompressionStream("gzip")) : body;
        this.onMessage(JSON.parse(new TextDecoder().decode(json)), size + parts.length);
      } catch (error) {
        console.error("tandem couldn't handle a message", error);
      }
    });
  }
}

export class Encoder {
  private queue: Promise<void> = Promise.resolve();

  send(message: unknown, write: (frames: Uint8Array[]) => void): void {
    const encoded = encode(message);
    this.queue = this.queue.then(async () => write(await encoded));
  }
}
