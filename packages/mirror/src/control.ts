import type { NodeId } from "./protocol.ts";
import { composedParent, defaultIsMasked, type NodeRegistry } from "./serialize.ts";

export type ControlAction =
  | { kind: "click"; id: NodeId; fx: number; fy: number }
  | { kind: "hover"; id: NodeId; fx: number; fy: number }
  | { kind: "input"; id: NodeId; value: string; commit?: boolean }
  | { kind: "key"; id: NodeId; key: string }
  | { kind: "select"; id: NodeId; index: number };

export type Anchor = { id: NodeId; fx: number; fy: number };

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
    if (pressed) (el.closest(FOCUSABLE) as HTMLElement | null)?.focus({ preventScroll: true });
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
