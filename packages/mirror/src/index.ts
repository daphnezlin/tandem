export * from "./protocol.ts";
export { NodeRegistry, serializeNode, defaultIsMasked, absolutize, rewriteCssUrls, rewriteSrcset } from "./serialize.ts";
export { ChangeRecorder, type RecorderOptions } from "./recorder.ts";
export { Mirror } from "./mirror.ts";
export { shapeOf, type Shape } from "./shape.ts";
export { installPageHooks, installDispatchingHooks, HOOK_EVENT, CONTROL_EVENT, type HookEvent } from "./hooks.ts";
export { Controller, anchorFor, pointFor, elementOf, editableRoot, pointOf, caretOf, selectedRange, placeCaret, type ControlAction, type Anchor, type Point, type Caret } from "./control.ts";
export { scrollPosition, applyScrollPosition, type ScrollPosition } from "./scroll.ts";
export { splitSnapshot, type Fill } from "./split.ts";
