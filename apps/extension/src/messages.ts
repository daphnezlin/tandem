import type { Batch, Snapshot } from "@tandem/mirror";

export type HostMessage = { type: "snapshot"; snapshot: Snapshot } | { type: "batch"; batch: Batch };

export type ToHost = { type: "resync" } | { type: "stop" };

export type ToViewer = HostMessage | { type: "waiting" } | { type: "ended" };

export type FromViewer = { type: "resync" } | { type: "ping" };

export type Request = { type: "share"; tabId: number } | { type: "stop"; tabId: number } | { type: "status"; tabId: number };
