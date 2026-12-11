import type { Anchor, Batch, Caret, ControlAction, Fill, ScrollPosition, Snapshot } from "@tandem/mirror";
import type { Cursor } from "@tandem/wire";

export type RecorderMessage =
  | { type: "snapshot"; snapshot: Snapshot; fills: Fill[]; since: number }
  | { type: "batch"; batch: Batch; since: number; sent: number }
  | { type: "viewport"; width: number; height: number }
  | { type: "pointer"; anchor: Anchor | null }
  | { type: "scroll"; position: ScrollPosition }
  | { type: "asset-data"; id: number; ok: true; data: string }
  | { type: "asset-data"; id: number; ok: false; reason: string; loaded: boolean }
  | { type: "box-scroll"; id: number; top: number; left: number }
  | { type: "token"; token: string }
  | { type: "link"; parentToken: string; node: number }
  | { type: "caret"; peer: string; caret: Caret | null };

export type ToRecorder =
  | { type: "resync" }
  | { type: "stop" }
  | { type: "control"; peer: string; action: ControlAction }
  | { type: "leave"; peer: string }
  | { type: "cursors"; cursors: Cursor[] }
  | { type: "tap"; cursor: Cursor }
  | { type: "fetch-asset"; id: number; url: string };

export type Share = { tabId: number; room: string; token: string; link: string; control: boolean };

export type OffscreenRequest =
  | { target: "offscreen"; type: "start"; share: Share }
  | { target: "offscreen"; type: "stop"; tabId: number }
  | { target: "offscreen"; type: "control"; tabId: number; allowed: boolean };

export type Request =
  | { type: "share"; tabId: number }
  | { type: "stop"; tabId: number }
  | { type: "status"; tabId: number }
  | { type: "control"; tabId: number; allowed: boolean };
