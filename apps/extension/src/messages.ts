import type { Batch, Snapshot } from "@tandem/mirror";

export type RecorderMessage = { type: "snapshot"; snapshot: Snapshot; since: number } | { type: "batch"; batch: Batch; since: number };

export type ToRecorder = { type: "resync" } | { type: "stop" };

export type Share = { tabId: number; room: string; token: string; link: string };

export type OffscreenRequest =
  | { target: "offscreen"; type: "start"; share: Share }
  | { target: "offscreen"; type: "stop"; tabId: number };

export type Request = { type: "share"; tabId: number } | { type: "stop"; tabId: number } | { type: "status"; tabId: number };
