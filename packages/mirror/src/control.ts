import type { NodeId } from "./protocol.ts";
import { composedParent, defaultIsMasked, type NodeRegistry } from "./serialize.ts";

export type ControlAction =
  | { kind: "click"; id: NodeId; fx: number; fy: number }
  | { kind: "hover"; id: NodeId; fx: number; fy: number }
  | { kind: "input"; id: NodeId; value: string; commit?: boolean }
  | { kind: "key"; id: NodeId; key: string }
  | { kind: "select"; id: NodeId; index: number }
  | { kind: "edit"; id: NodeId; inputType: string; data?: string; start: Point; end: Point };

export type Anchor = { id: NodeId; fx: number; fy: number };

export type Point = { id: NodeId; offset: number };

export type Caret = { anchor: Point; focus: Point };

const COMMANDS: Record<string, string> = {
  insertParagraph: "insertParagraph",
  insertLineBreak: "insertLineBreak",
  formatBold: "bold",
  formatItalic: "italic",
  formatUnderline: "underline",
  formatStrikeThrough: "strikeThrough",
};

const TEXT_INPUTS = new Set(["insertText", "insertReplacementText", "insertFromPaste", "insertFromDrop", "insertFromYank"]);

export function editableRoot(node: Node | undefined): HTMLElement | null {
  let el = elementOf(node) as HTMLElement | null;
  if (!el?.isContentEditable) return null;
  while (el.parentElement?.isContentEditable) el = el.parentElement;
  return el;
}

export function pointOf(node: Node, offset: number, idOf: (node: Node) => NodeId | undefined): Point | null {
  const id = idOf(node);
  return id === undefined ? null : { id, offset };
}

type ComposedSelection = Selection & { getComposedRanges?: (options: { shadowRoots: ShadowRoot[] }) => StaticRange[] };
type SelectableRoot = ShadowRoot & { getSelection?: () => Selection | null };

export function selectedRange(node: Node): AbstractRange | null {
  const doc = node.ownerDocument;
  const selection = doc?.getSelection() as ComposedSelection | null | undefined;
  if (!doc || !selection) return null;
  const shadowRoots: ShadowRoot[] = [];
  for (let tree = node.getRootNode(); tree !== doc && "host" in tree; tree = (tree as ShadowRoot).host.getRootNode()) {
    shadowRoots.push(tree as ShadowRoot);
  }
  const inside = (range: AbstractRange) => range.startContainer.getRootNode() === node.getRootNode();
  if (shadowRoots.length) {
    try {
      const range = selection.getComposedRanges?.({ shadowRoots })[0];
      if (range && inside(range)) return range;
    } catch {}
    const own = (shadowRoots[0] as SelectableRoot).getSelection?.();
    if (own?.rangeCount) return own.getRangeAt(0);
  }
  return selection.rangeCount ? selection.getRangeAt(0) : null;
}

export function caretOf(range: AbstractRange | null, idOf: (node: Node) => NodeId | undefined): Caret | null {
  if (!range) return null;
  const anchor = pointOf(range.startContainer, range.startOffset, idOf);
  const focus = pointOf(range.endContainer, range.endOffset, idOf);
  return anchor && focus ? { anchor, focus } : null;
}

export function placeCaret(selection: Selection | null, caret: Caret, nodeOf: (id: NodeId) => Node | undefined): boolean {
  const anchor = nodeOf(caret.anchor.id);
  const focus = nodeOf(caret.focus.id);
  if (!selection || !anchor?.isConnected || !focus?.isConnected) return false;
  selection.setBaseAndExtent(anchor, clampOffset(anchor, caret.anchor.offset), focus, clampOffset(focus, caret.focus.offset));
  return true;
}

type PolicyDocument = Document & { featurePolicy?: { allowsFeature(feature: string): boolean } };

function focusOn(el: HTMLElement | null): void {
  if (!el) return;
  const policy = (el.ownerDocument as PolicyDocument).featurePolicy;
  if (policy && !policy.allowsFeature("focus-without-user-activation")) return;
  el.focus({ preventScroll: true });
}

function clampOffset(node: Node, offset: number): number {
  const max = node.nodeType === Node.TEXT_NODE ? (node as Text).data.length : node.childNodes.length;
  return Math.min(max, Math.max(0, Number.isFinite(offset) ? Math.floor(offset) : 0));
}

const FOCUSABLE = "input, textarea, select, button, a[href], [tabindex], [contenteditable]";
const KEYS = new Set(["Enter", "Escape", "Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);

type Win = Window & typeof globalThis;

export function elementOf(node: Node | undefined): Element | null {
  if (!node) return null;
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

export function anchorFor(node: Node, clientX: number, clientY: number, idOf: (node: Node) => NodeId | undefined): Anchor | null {
  let current: Node | null = node;
  while (current) {
    const id = idOf(current);
    const el = elementOf(current);
    if (id !== undefined && el) {
      const rect = el.getBoundingClientRect();
      const fx = rect.width ? (clientX - rect.left) / rect.width : 0.5;
      const fy = rect.height ? (clientY - rect.top) / rect.height : 0.5;
      return { id, fx: clamp(fx), fy: clamp(fy) };
    }
    current = composedParent(current);
  }
  return null;
}

export function pointFor(el: Element, fx: number, fy: number): { x: number; y: number } {
  const rect = el.getBoundingClientRect();
  return { x: rect.left + clamp(fx) * rect.width, y: rect.top + clamp(fy) * rect.height };
}

const clamp = (value: number) => Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0.5));

export class Controller {
  private hovered = new Map<string, Element>();

  constructor(
    private registry: NodeRegistry,
    private isMasked: (el: Element) => boolean = defaultIsMasked,
  ) {}

  apply(actor: string, action: ControlAction): boolean {
    const el = elementOf(this.registry.node(action.id));
    if (!el?.isConnected) return false;
    const win = el.ownerDocument.defaultView as Win | null;
    if (!win) return false;
    switch (action.kind) {
      case "click":
        return this.click(win, el, action.fx, action.fy);
      case "hover":
        return this.hover(win, actor, el, action.fx, action.fy);
      case "input":
        return this.input(win, el, action.value, action.commit ?? false);
      case "key":
        return this.key(win, el, action.key);
      case "select":
        return this.select(win, el, action.index);
      case "edit":
        return this.edit(win, el, action);
    }
  }

  leave(actor: string): void {
    const previous = this.hovered.get(actor);
    this.hovered.delete(actor);
    const win = previous?.ownerDocument.defaultView as Win | null | undefined;
    if (previous?.isConnected && win) this.mouse(win, previous, "mouseout", 0, 0, null);
  }

  private mouse(win: Win, el: Element, type: string, x: number, y: number, related: Element | null, buttons = 0) {
    const init: PointerEventInit = {
      bubbles: !["mouseenter", "mouseleave", "pointerenter", "pointerleave"].includes(type),
      cancelable: true,
      composed: true,
      clientX: x,
      clientY: y,
      button: 0,
      buttons,
      relatedTarget: related,
      view: win,
      detail: type === "click" ? 1 : 0,
    };
    const event = type.startsWith("pointer")
      ? new win.PointerEvent(type, { ...init, pointerId: 1, pointerType: "mouse", isPrimary: true })
      : new win.MouseEvent(type, init);
    return el.dispatchEvent(event);
  }

  private click(win: Win, el: Element, fx: number, fy: number): boolean {
    const { x, y } = pointFor(el, fx, fy);
    this.mouse(win, el, "pointerdown", x, y, null, 1);
    const pressed = this.mouse(win, el, "mousedown", x, y, null, 1);
    if (pressed) focusOn(el.closest(FOCUSABLE) as HTMLElement | null);
    this.mouse(win, el, "pointerup", x, y, null);
    this.mouse(win, el, "mouseup", x, y, null);
    this.mouse(win, el, "click", x, y, null);
    return true;
  }

  private hover(win: Win, actor: string, el: Element, fx: number, fy: number): boolean {
    const { x, y } = pointFor(el, fx, fy);
    const previous = this.hovered.get(actor);
    if (previous !== el) {
      if (previous?.isConnected) {
        this.mouse(win, previous, "pointerout", x, y, el);
        this.mouse(win, previous, "mouseout", x, y, el);
        this.mouse(win, previous, "mouseleave", x, y, el);
      }
      this.mouse(win, el, "pointerover", x, y, previous ?? null);
      this.mouse(win, el, "mouseover", x, y, previous ?? null);
      this.mouse(win, el, "mouseenter", x, y, previous ?? null);
      this.hovered.set(actor, el);
    }
    this.mouse(win, el, "pointermove", x, y, null);
    this.mouse(win, el, "mousemove", x, y, null);
    return true;
  }

  private input(win: Win, el: Element, value: string, commit: boolean): boolean {
    if (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA") return false;
    if (this.isMasked(el)) return false;
    const proto = el.tagName === "INPUT" ? win.HTMLInputElement.prototype : win.HTMLTextAreaElement.prototype;
    const field = el as HTMLInputElement;
    if (field.value !== value) {
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(field, value);
      field.dispatchEvent(new win.InputEvent("input", { bubbles: true, composed: true, inputType: "insertText" }));
    }
    if (commit) field.dispatchEvent(new win.Event("change", { bubbles: true }));
    return true;
  }

  private key(win: Win, el: Element, key: string): boolean {
    if (!KEYS.has(key)) return false;
    const init = { key, code: key, bubbles: true, cancelable: true, composed: true };
    const allowed = el.dispatchEvent(new win.KeyboardEvent("keydown", init));
    el.dispatchEvent(new win.KeyboardEvent("keyup", init));
    if (allowed && key === "Enter" && el.tagName === "INPUT") {
      const form = (el as HTMLInputElement).form;
      if (form) form.requestSubmit();
    }
    return true;
  }

  private edit(win: Win, el: Element, action: Extract<ControlAction, { kind: "edit" }>): boolean {
    const root = editableRoot(el);
    if (!root || root !== el || this.isMasked(root)) return false;
    const start = this.registry.node(action.start.id);
    const end = this.registry.node(action.end.id);
    if (!start || !end || !root.contains(start) || !root.contains(end)) return false;
    const command = TEXT_INPUTS.has(action.inputType)
      ? "insertText"
      : action.inputType.startsWith("delete")
        ? action.inputType === "deleteContentForward" ? "forwardDelete" : "delete"
        : COMMANDS[action.inputType];
    if (!command || (command === "insertText" && !action.data)) return false;
    focusOn(root);
    const selection = win.getSelection();
    if (!selection) return false;
    selection.setBaseAndExtent(start, clampOffset(start, action.start.offset), end, clampOffset(end, action.end.offset));
    const run = command === "forwardDelete" && !selection.isCollapsed ? "delete" : command;
    root.ownerDocument.execCommand(run, false, action.data);
    return true;
  }

  private select(win: Win, el: Element, index: number): boolean {
    if (el.tagName !== "SELECT") return false;
    const select = el as HTMLSelectElement;
    if (index < 0 || index >= select.options.length) return false;
    select.selectedIndex = index;
    select.dispatchEvent(new win.Event("input", { bubbles: true }));
    select.dispatchEvent(new win.Event("change", { bubbles: true }));
    return true;
  }
}
